// What the job runner needs from a browser. The real one is browser.ts; tests use a fake.
export type Folder = 'inbox' | 'requests' | 'hidden_requests';
export interface Thread {
  /** The display name the inbox shows. */
  name: string;
  /** Left out for group chats, and when two people with the same display name cannot be told apart. */
  username?: string;
  preview: string;
  unread: boolean;
}
export interface Message {
  from: 'me' | 'them';
  /** Empty for a picture or video sent without words. */
  text: string;
  media?: ChatMedia[];
}
export interface ChatMedia {
  /** "other" is something in the chat that is neither text, picture nor video, such as a voice message. */
  kind: 'image' | 'video' | 'post' | 'other';
  /** A shared post or Reel. */
  link?: string;
  /** The picture itself. Left out when Instagram would not give it, and for older ones past the first few. */
  data?: { bytes: Uint8Array; type: string };
}

export interface Driver {
  // Tells the driver who the account's owner is, so it can check the browser is signed in as them.
  // Called by the runner before every op.
  expectOwner(accountId: string, username: string): void;
  readInbox(accountId: string, limit: number, folder: Folder): Promise<Thread[]>;
  readThread(accountId: string, username: string, limit: number): Promise<Message[]>;
  // Returns a short note when something was only partly done (for example, text sent but not the picture).
  // Text, a picture or video, or both.
  sendDm(accountId: string, username: string, text: string | undefined, filePath?: string): Promise<string | undefined>;
  likePost(accountId: string, url: string): Promise<void>;
  comment(accountId: string, url: string, text: string): Promise<void>;
  // `files` are local paths; `owner` is the account's username, used to find the new post afterwards.
  post(accountId: string, owner: string, files: string[], caption: string | undefined): Promise<string | undefined>;
  reel(accountId: string, owner: string, file: string, caption: string | undefined): Promise<string | undefined>;
  story(accountId: string, file: string): Promise<void>;
  // Returns a note such as "already reposted" when nothing was clicked.
  repost(accountId: string, url: string): Promise<string | undefined>;
  // Undo and edit ops: each acts only on the owner's own content and verifies the result.
  unlikePost(accountId: string, url: string): Promise<string | undefined>;
  undoRepost(accountId: string, url: string): Promise<string | undefined>;
  deleteComment(accountId: string, url: string, text: string): Promise<void>;
  deletePost(accountId: string, url: string): Promise<void>;
  editCaption(accountId: string, url: string, caption: string): Promise<void>;
  deleteStory(accountId: string, which: 'latest' | 'all'): Promise<number>;
  unsendDm(accountId: string, username: string, text: string): Promise<void>;
  // Message requests. Accepting returns a note when there was nothing to accept.
  acceptRequest(accountId: string, username: string): Promise<string | undefined>;
  deleteRequest(accountId: string, username: string): Promise<void>;
  /** Closes one account's Chrome, which ends the action it is in. */
  stop(accountId: string): Promise<void>;
  close(): Promise<void>;
}

// Instagram showed a challenge or block page.
export class Blocked extends Error {}
// The saved session is gone.
export class NeedsLogin extends Error {}
// The website does not offer this action.
export class NotSupported extends Error {}
// A different user is signed in than the account's owner. Reported as needs_login; nothing was done.
export class WrongAccount extends NeedsLogin {}
