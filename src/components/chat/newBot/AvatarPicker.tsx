import type { FC, ReactNode } from 'react';
import type { AgentBot } from '../../../services/agents/agentRoster';
import { PixelAvatarFigure } from '../BotAvatar';
import { BotFace, BUILTIN_FACES, randomFace, UPLOADABLE_FACES, type BotFaceSpec, type FaceShape } from '../BotFace';
import { ROLE_ACCENTS } from '../pixelAvatars';
import { shrinkPicture } from './shrinkPicture';

type PixelRole = Exclude<keyof typeof ROLE_ACCENTS, 'unknown' | 'postmortem'>;
type AvatarTab = 'faces' | 'upload' | 'pixel';

/** What is chosen on every tab. The open tab decides which one the bot gets. */
export interface AvatarChoice {
    tab: AvatarTab;
    /** `auto` follows the name of the bot. */
    face: BotFaceSpec | 'auto';
    picture: string | null;
    pictureShape: FaceShape;
    pixelRole: PixelRole;
}

export const FIRST_AVATAR: AvatarChoice = { tab: 'faces', face: 'auto', picture: null, pictureShape: 'circle', pixelRole: 'macro' };

const TABS: ReadonlyArray<{ id: AvatarTab; label: string }> = [
    { id: 'faces', label: 'Faces' },
    { id: 'upload', label: 'Upload' },
    { id: 'pixel', label: 'Pixel' },
];

const PIXEL_ROLES = (Object.keys(ROLE_ACCENTS) as Array<keyof typeof ROLE_ACCENTS>)
    .filter((role): role is PixelRole => role !== 'unknown' && role !== 'postmortem');

export const avatarOf = ({ tab, face, picture, pictureShape, pixelRole }: AvatarChoice): AgentBot['avatar'] => {
    if (tab === 'pixel') return { kind: 'pixel', role: pixelRole };
    if (tab === 'upload' && picture) return { kind: 'upload', src: picture, shape: pictureShape };
    return face === 'auto' ? { kind: 'auto' } : { kind: 'face', spec: face };
};

interface PickButtonProps {
    testId: string;
    label: string;
    isPicked: boolean;
    onPick: () => void;
    children: ReactNode;
}

const PickButton: FC<PickButtonProps> = ({ testId, label, isPicked, onPick, children }) => (
    <button
        type="button"
        onClick={onPick}
        data-testid={testId}
        aria-label={label}
        className={`flex h-11 w-11 items-center justify-center rounded-control border ${isPicked ? 'border-zinc-400 bg-zinc-800' : 'border-transparent hover:border-line'}`}
    >
        {children}
    </button>
);

interface AvatarPickerProps {
    choice: AvatarChoice;
    /** The name of the bot, for the letters and the automatic face. */
    name: string;
    onChange: (change: Partial<AvatarChoice>) => void;
}

const Faces: FC<AvatarPickerProps> = ({ choice: { face }, name, onChange }) => (
    <div className="mt-4">
        <div className="grid grid-cols-6 justify-items-center gap-2">
            <button
                type="button"
                onClick={() => onChange({ face: 'auto' })}
                data-testid="face-auto"
                aria-label="Auto face (follows the name)"
                className={`flex h-11 w-11 items-center justify-center rounded-control border text-ui-xs font-semibold ${
                    face === 'auto' ? 'border-zinc-400 bg-zinc-800 text-zinc-200' : 'border-hairline text-zinc-500 hover:border-line'
                }`}
            >
                Auto
            </button>
            {BUILTIN_FACES.map((spec, i) => (
                <PickButton
                    key={`${spec.shape}-${spec.hue}`}
                    testId={`face-${i}`}
                    label={`Face ${i + 1}`}
                    isPicked={face !== 'auto' && face.shape === spec.shape && face.hue === spec.hue}
                    onPick={() => onChange({ face: spec })}
                >
                    <BotFace face={spec} name={name} size={34} />
                </PickButton>
            ))}
        </div>
        <div className="mt-3 flex items-center justify-center gap-4">
            <button
                type="button"
                onClick={() => onChange({ face: randomFace() })}
                className="flex items-center gap-1.5 text-ui-sm font-medium text-zinc-300 hover:text-zinc-100"
            >
                ⟳ Randomize
            </button>
        </div>
        <p className="mt-1 text-center text-ui-dense text-zinc-600">
            {face === 'auto' ? 'Face follows the name.' : 'Pinned face.'}
        </p>
    </div>
);

const Upload: FC<AvatarPickerProps> = ({ choice: { picture, pictureShape }, name, onChange }) => (
    <div className="mt-4">
        <div className="grid grid-cols-3 justify-items-center gap-2">
            {UPLOADABLE_FACES.map(spec => (
                <PickButton
                    key={spec.shape}
                    testId={`upload-shape-${spec.shape}`}
                    label={`${spec.shape} clip`}
                    isPicked={pictureShape === spec.shape}
                    onPick={() => onChange({ pictureShape: spec.shape })}
                >
                    <BotFace face={spec} name={name} size={34} uploadSrc={picture ?? undefined} />
                </PickButton>
            ))}
        </div>
        <div className="mt-3 flex items-center justify-center">
            <label className="cursor-pointer rounded-control border border-hairline bg-surface-panel px-3 py-1.5 text-ui-sm font-medium text-zinc-300 hover:border-line hover:text-zinc-100">
                {picture ? 'Replace image…' : 'Upload image…'}
                <input
                    type="file"
                    accept="image/*"
                    data-testid="upload-input"
                    className="hidden"
                    onChange={e => {
                        const file = e.target.files?.[0];
                        if (file) void shrinkPicture(file).then(small => onChange({ picture: small }));
                    }}
                />
            </label>
        </div>
        <p className="mt-1 text-center text-ui-dense text-zinc-600">
            {picture ? 'Stored locally, downscaled to 96px.' : 'Pick an image — it stays on this device.'}
        </p>
    </div>
);

const Pixels: FC<AvatarPickerProps> = ({ choice: { pixelRole }, onChange }) => (
    <div className="mt-4">
        <div className="grid grid-cols-7 justify-items-center gap-2">
            {PIXEL_ROLES.map(role => (
                <PickButton key={role} testId={`pixel-${role}`} label={`Pixel ${role}`} isPicked={pixelRole === role} onPick={() => onChange({ pixelRole: role })}>
                    <PixelAvatarFigure role={role} size={34} />
                </PickButton>
            ))}
        </div>
        <p className="mt-3 text-center text-ui-dense text-zinc-600">Our pixel seats, role-colored.</p>
    </div>
);

const PANELS: Record<AvatarTab, FC<AvatarPickerProps>> = { faces: Faces, upload: Upload, pixel: Pixels };

const Preview: FC<Pick<AvatarPickerProps, 'choice' | 'name'>> = ({ choice: { tab, face, picture, pictureShape, pixelRole }, name }) => {
    if (tab === 'pixel') return <PixelAvatarFigure role={pixelRole} size={72} />;
    if (tab === 'faces') return <BotFace face={face} name={name} size={72} />;
    return <BotFace face={{ shape: pictureShape, hue: '#000000' }} name={name} size={72} uploadSrc={picture ?? undefined} />;
};

/** The picture of a new bot: a face, an own picture, or a pixel figure. */
const AvatarPicker: FC<AvatarPickerProps> = props => {
    const { choice, name, onChange } = props;
    const Panel = PANELS[choice.tab];
    return (
        <>
            <div className="mt-5 flex justify-center"><Preview choice={choice} name={name} /></div>
            <div className="mt-4 flex justify-center gap-1">
                {TABS.map(({ id, label }) => (
                    <button
                        key={id}
                        type="button"
                        onClick={() => onChange({ tab: id })}
                        data-testid={`avatar-tab-${id}`}
                        className={`rounded-control px-3 py-1.5 text-ui-sm font-semibold transition-colors ${
                            choice.tab === id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'
                        }`}
                    >
                        {label}
                    </button>
                ))}
            </div>
            <Panel {...props} />
        </>
    );
};

export default AvatarPicker;
