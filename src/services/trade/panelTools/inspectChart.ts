/** The model looking at the chart as a picture. */

import type { DeskToolResult } from '../../analysis/DeskToolsService';
import type { PanelToolRun } from './run';

/** Shrink a large capture to a size worth sending. On any failure, use the original. */
const shrinkChartImageDataUrl = (dataUrl: string, maxDim = 1280): Promise<string> =>
    new Promise(resolve => {
        try {
            if (typeof document === 'undefined' || dataUrl.length < 400_000) return resolve(dataUrl);
            const img = new Image();
            img.onload = () => {
                try {
                    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.max(1, Math.round(img.width * scale));
                    canvas.height = Math.max(1, Math.round(img.height * scale));
                    const ctx = canvas.getContext('2d');
                    if (!ctx) return resolve(dataUrl);
                    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                    const out = canvas.toDataURL('image/png');
                    resolve(out.length > 0 ? out : dataUrl);
                } catch {
                    resolve(dataUrl);
                }
            };
            img.onerror = () => resolve(dataUrl);
            img.src = dataUrl;
        } catch {
            resolve(dataUrl);
        }
    });

/** Run `inspect_chart_image`. */
export const inspectChart = async (run: PanelToolRun): Promise<DeskToolResult> => {
    const { call, name, receipt, deps } = run;
    const { captureChartPng } = deps;
    // Offered only to models that can read images. The picture goes back as an image part.
    const png = captureChartPng?.();
    if (!png) {
        return receipt(false, 'inspect_chart_image: no chart canvas is available to capture right now — the chart may not be mounted on this surface.');
    }
    const image = await shrinkChartImageDataUrl(png);
    if (!image || !image.startsWith('data:image')) {
        return receipt(false, 'inspect_chart_image: the canvas capture failed — nothing was attached.');
    }
    return {
        toolCallId: call.id,
        name,
        ok: true,
        content: `Chart image captured (${Math.max(1, Math.round(image.length / 1024))} KB, candles + studies + every committed drawing, yours included) — it is attached below for visual inspection alongside the deterministic numbers.`,
        imagePart: { type: 'image_url', image_url: { url: image } },
    };
};
