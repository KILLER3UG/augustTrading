/** Pictures are kept in localStorage, which is small. */
const SIZE_PX = 96;

const readDataUrl = (file: File): Promise<string> => new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = (): void => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.readAsDataURL(file);
});

/** The middle of a picture as a small square PNG. The original when the browser can't draw it. */
export async function shrinkPicture(file: File): Promise<string> {
    const original = await readDataUrl(file);
    return new Promise(resolve => {
        const image = new Image();
        image.onload = (): void => {
            const canvas = document.createElement('canvas');
            canvas.width = SIZE_PX;
            canvas.height = SIZE_PX;
            const context = canvas.getContext('2d');
            if (!context) {
                resolve(original);
                return;
            }
            const scale = Math.max(SIZE_PX / image.width, SIZE_PX / image.height);
            const width = image.width * scale;
            const height = image.height * scale;
            context.drawImage(image, (SIZE_PX - width) / 2, (SIZE_PX - height) / 2, width, height);
            resolve(canvas.toDataURL('image/png'));
        };
        image.onerror = (): void => resolve(original);
        image.src = original;
    });
}
