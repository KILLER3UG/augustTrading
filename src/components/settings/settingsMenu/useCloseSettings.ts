import { useCallback, useEffect, useState } from 'react';
import { useEscapeClose } from '../../../hooks/useEscapeClose';
import type { useConfirmDialog } from '../../shared/ConfirmDialog';

/**
 * Closing Settings. Unsaved changes to a provider would be lost, so it asks first. Escape, the X, "Back to app" and a
 * click outside all come through here.
 */
export const useCloseSettings = (isVisible: boolean, onClose: () => void, confirm: ReturnType<typeof useConfirmDialog>['confirm']) => {
    const [isDirty, setIsDirty] = useState(false);

    // A draft that was given up must not count when Settings opens again.
    useEffect(() => {
        if (!isVisible) setIsDirty(false);
    }, [isVisible]);

    const requestClose = useCallback(() => {
        if (!isDirty) {
            onClose();
            return;
        }
        void confirm({
            title: 'Discard unsaved changes?',
            message: 'You have unsaved provider edits. Closing Settings will discard them.',
            confirmLabel: 'Discard',
            destructive: true,
        }).then(ok => {
            if (ok) {
                setIsDirty(false);
                onClose();
            }
        });
    }, [isDirty, onClose, confirm]);

    useEscapeClose(isVisible, requestClose);

    return { requestClose, setIsDirty };
};
