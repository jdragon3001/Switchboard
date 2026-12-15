// What the job runner needs from a browser. The real one is browser.ts; tests use a fake.
export type Folder = 'inbox' | 'requests' | 'hidden_requests';
export interface Thread {
  /** The display name the inbox shows. */
  name: string;
  /** Left out for group chats, and when two people with the same display name cannot be told apart. */
  username?: string;
  preview: string;
  /** When the last message came, as the site writes it. LinkedIn only. */
  when?: string;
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

export interface Person {
  name: string;
  username: string;
  /** 1st means connected. */
  degree: string;
  headline: string;
  place: string;
}
export interface Invite {
  name: string;
  username: string;
  /** Everything the row says: who they are and, when there is one, their note. */
  about: string;
}

/** LinkedIn. `username` is the end of a profile link, or the id LinkedIn gives a person. */
export interface LiDriver {
  expectOwner(accountId: string, username: string): void;
  findPeople(accountId: string, query: string, limit: number): Promise<Person[]>;
  readInbox(accountId: string, limit: number): Promise<Thread[]>;
  readThread(accountId: string, username: string, limit: number): Promise<Message[]>;
  sendDm(accountId: string, username: string, text: string | undefined, filePath?: string): Promise<string | undefined>;
  // Returns a note such as how many personal notes are left this month.
  connect(accountId: string, username: string, note?: string): Promise<string | undefined>;
  withdrawInvite(accountId: string, username: string): Promise<void>;
  readInvites(accountId: string, limit: number, sent?: boolean): Promise<Invite[]>;
  acceptInvite(accountId: string, username: string): Promise<void>;
  post(accountId: string, text: string | undefined, files: string[]): Promise<string | undefined>;
  deletePost(accountId: string, url: string): Promise<void>;
  comment(accountId: string, url: string, text: string): Promise<void>;
  deleteComment(accountId: string, url: string, text: string): Promise<void>;
  setLike(accountId: string, url: string, on: boolean): Promise<string | undefined>;
  repost(accountId: string, url: string, text?: string): Promise<string | undefined>;
  stop(accountId: string): Promise<void>;
  close(): Promise<void>;
}

// The site showed a challenge or block page.
export class Blocked extends Error {}
// The saved session is gone.
export class NeedsLogin extends Error {}
// The website does not offer this action.
export class NotSupported extends Error {}
// A different user is signed in than the account's owner. Reported as needs_login; nothing was done.
export class WrongAccount extends NeedsLogin {}
