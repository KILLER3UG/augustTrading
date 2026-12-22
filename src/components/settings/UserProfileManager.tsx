import React, { useState, useRef } from 'react';
import { UserIcon, UploadIcon, TrashIcon, CloseIcon } from '../shared/Icons';
import { Button } from '../ui/Button';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { DISCLAIMER_FIRST_RUN } from '../../constants/disclaimer';
import { toneClass, TONE } from '../../utils/runStatus';

interface UserProfileManagerProps {
  isVisible: boolean;
  isLoading?: boolean;
  onUserSelect: (username: string) => void | Promise<void>;
  existingUsers: string[];
  onImportProfile: (fileContent: string) => Promise<void>;
  onDeleteUser: (username: string) => void | Promise<void>;
  onClose?: () => void;
}

const UserProfileManager: React.FC<UserProfileManagerProps> = ({ isVisible, isLoading = false, onUserSelect, existingUsers, onImportProfile, onDeleteUser, onClose }) => {
  const [newUsername, setNewUsername] = useState('');
  const [formError, setFormError] = useState('');
  const [isPending, setIsPending] = useState(false);
  const [selectedUser, setSelectedUser] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isBusy = isLoading || isPending;

  const isFreshBlank = isVisible && existingUsers.length === 0;
  // A fresh install cannot close to a blank canvas, nor can a pending
  // profile operation be dismissed halfway through.
  const canClose = !isFreshBlank && !isBusy;
  useEscapeClose(Boolean(onClose) && isVisible && canClose, () => onClose?.());
  // Reachable by keyboard before this, but Tab walked straight out of the
  // dialog into the page behind it.
  const trapRef = useFocusTrap<HTMLDivElement>(isVisible);

  if (!isVisible) return null;

  const runAction = async (action: () => void | Promise<void>, username: string | null = null): Promise<void> => {
    // The ref also guards repeated events before React commits disabled state.
    if (isLoading || pendingRef.current) return;
    pendingRef.current = true;
    setIsPending(true);
    setSelectedUser(username);
    setFormError('');
    try {
      await action();
    } catch (error) {
      console.error('[UserProfileManager] Profile operation failed:', error);
      setFormError('That did not go through. Try again.');
    } finally {
      pendingRef.current = false;
      setIsPending(false);
    }
  };

  const handleCreateUser = (e: React.FormEvent): void => {
    e.preventDefault();
    if (isBusy || pendingRef.current) return;
    const trimmedUsername = newUsername.trim();
    if (trimmedUsername) {
      if (existingUsers.find(u => u.toLowerCase() === trimmedUsername.toLowerCase())) {
        setFormError('A workspace with that name already exists. Pick another name.');
      } else {
        void runAction(() => onUserSelect(trimmedUsername), trimmedUsername);
      }
    }
  };

  const handleImportClick = (): void => {
    if (!isBusy && !pendingRef.current) fileInputRef.current?.click();
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void runAction(async (): Promise<void> => {
      const text = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (): void => {
          if (typeof reader.result === 'string') resolve(reader.result);
          else reject(new Error('Could not read the file.'));
        };
        reader.onerror = (): void => reject(new Error('Error reading file.'));
        reader.readAsText(file);
      });
      await onImportProfile(text);
    });
  };

  return (
    <div ref={trapRef} className="fixed inset-0 bg-surface-page z-modal flex items-center justify-center p-4 animate-fade-in" role="dialog" aria-modal="true" aria-label="User profile selection" aria-busy={isBusy} onClick={(e) => { if (e.target === e.currentTarget && canClose && !pendingRef.current) onClose?.(); }}>
      <div className="relative w-full max-w-md overflow-hidden rounded-card border border-hairline bg-surface-panel shadow-elevated">
        {onClose && !isFreshBlank && (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => { if (!pendingRef.current) onClose(); }}
            aria-label="Close user selection"
            className="absolute right-4 top-4 rounded-control p-2 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-white"
          >
            <CloseIcon />
          </button>
        )}

        <header className="px-8 pb-6 pt-8">
          <h1 className="text-ui-display font-semibold tracking-[-0.03em] text-zinc-100">August Trading</h1>
          <p className="mt-1.5 text-ui-base text-zinc-400">
            {isFreshBlank ? 'Name a workspace to open the desk. You connect an AI model next.' : 'Pick up a workspace, or start another.'}
          </p>
        </header>

        <div className="space-y-6 px-8 pb-8">
          {isBusy && <p role="status" className="text-ui-sm text-zinc-300">{selectedUser ? `Opening ${selectedUser}…` : 'Working on it…'}</p>}

          {existingUsers.length > 0 && (
            <section aria-label="Your workspaces">
              <h2 className="mb-2 text-ui-sm font-medium text-zinc-300">Your workspaces</h2>
              <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1 custom-scrollbar">
                {existingUsers.map(user => (
                  <div key={user} className="flex items-center gap-1 rounded-control border border-hairline bg-zinc-800 pr-2">
                    <button
                      type="button"
                      aria-label={`Continue session as ${user}`}
                      aria-busy={isBusy && selectedUser === user}
                      disabled={isBusy}
                      className="group flex min-w-0 flex-1 items-center gap-3 rounded-control p-3 text-left transition-colors hover:bg-zinc-700 disabled:cursor-wait disabled:opacity-60"
                      onClick={() => { void runAction(() => onUserSelect(user), user); }}
                    >
                      <span className="shrink-0 text-zinc-500 transition-colors group-hover:text-zinc-300" aria-hidden="true">
                        <UserIcon />
                      </span>
                      <span className="flex-1 truncate text-ui-base font-medium text-zinc-200 group-hover:text-white" title={user}>{user}</span>
                      {isBusy && selectedUser === user && <span className="text-ui-sm text-zinc-400">Loading…</span>}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => { void runAction(() => onDeleteUser(user)); }}
                      aria-label={`Delete user ${user}`}
                      className={`rounded-control p-2 text-zinc-500 transition-colors ${TONE.negative.hoverText} ${TONE.negative.focusText} ${TONE.negative.hoverSurface} disabled:cursor-wait disabled:opacity-30`}
                      title="Delete workspace"
                    >
                      <TrashIcon />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          <form onSubmit={handleCreateUser}>
            <label htmlFor="workspace-name" className="mb-2 block text-ui-sm font-medium text-zinc-300">
              {isFreshBlank ? 'Workspace name' : 'New workspace'}
            </label>
            <div className="flex items-stretch gap-2">
              <input
                id="workspace-name"
                type="text"
                disabled={isBusy}
                value={newUsername}
                onChange={(e) => { setNewUsername(e.target.value); setFormError(''); }}
                placeholder="Create New Workspace"
                className={`min-w-0 flex-1 rounded-control border bg-surface-page px-3.5 py-2.5 text-ui-base text-white placeholder-zinc-600 transition-colors focus:border-line focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${formError ? TONE.negative.strongBorder : 'border-hairline'}`}
                autoFocus
                autoComplete="off"
                aria-invalid={!!formError}
                aria-describedby={formError ? 'username-error' : undefined}
              />
              <Button type="submit" variant="primary" size="md" disabled={isBusy || !newUsername.trim()} className="shrink-0 px-4">
                Create
              </Button>
            </div>
            {formError && <p id="username-error" className={`mt-2 text-ui-sm ${toneClass('negative')}`} role="alert">{formError}</p>}
          </form>

          <div className="flex items-center justify-between gap-3 border-t border-hairline pt-4">
            <p className="text-ui-sm text-zinc-500">Moving from another computer?</p>
            <input
              type="file"
              disabled={isBusy}
              ref={fileInputRef}
              onChange={handleFileChange}
              className="hidden"
              accept=".json"
            />
            <Button variant="ghost" size="md" disabled={isBusy} onClick={handleImportClick} className="shrink-0">
              <UploadIcon className="h-4 w-4" aria-hidden="true" /> Import a backup
            </Button>
          </div>
        </div>

        <p className="border-t border-hairline px-8 py-4 text-ui-xs leading-relaxed text-zinc-500">{DISCLAIMER_FIRST_RUN}</p>
      </div>
    </div>
  );
};

export default UserProfileManager;
