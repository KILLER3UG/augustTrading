import React from 'react';

const GroupChatView = React.lazy(() => import('../chat/GroupChatView'));

type GroupChatViewProps = React.ComponentProps<typeof GroupChatView>;

/** The IN-CONTENT skeleton: the room view lazy-chunks inside the conversation
 *  area, where a blank beat reads as a crash (a surface skeleton would paint
 *  a second page frame inside the page). A few muted message rows, centred
 *  like the thread it becomes, so the chunk swap shifts nothing. */
const RoomSkeleton: React.FC = () => (
    <div className="flex h-full min-h-0 w-full flex-col gap-3 p-4" role="status" aria-label="Loading">
        <div className="h-6 w-48 animate-pulse self-start rounded-control bg-surface-panel" />
        <div className="mx-auto flex w-full max-w-[840px] flex-1 flex-col justify-end gap-3 pb-4">
            <div className="h-4 w-3/5 animate-pulse rounded-control bg-surface-panel" />
            <div className="h-4 w-2/5 animate-pulse self-end rounded-control bg-surface-panel" />
            <div className="h-4 w-4/5 animate-pulse rounded-control bg-surface-panel" />
        </div>
    </div>
);

/**
 * The room view, rendered by both the Chart AI dock and the Agents surface
 * from the SAME runners (App's `renderGroupSurface`) instead of two copies
 * that can drift. A room deleted while open says so. Lifted out of `App`
 * (O-105) unchanged.
 */
const GroupRoomSurface: React.FC<Omit<GroupChatViewProps, 'group'> & { group: GroupChatViewProps['group'] | undefined }> = ({ group, ...room }) => {
    if (!group) return <p className="p-4 text-ui-dense leading-5 text-zinc-500">This room was deleted.</p>;
    return (
        <React.Suspense fallback={<RoomSkeleton />}>
            <GroupChatView group={group} {...room} />
        </React.Suspense>
    );
};

export default GroupRoomSurface;
