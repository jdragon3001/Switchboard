// What the job runner needs from a browser. The real one is browser.ts; tests use a fake.
export interface Thread {
  username: string;
  preview: string;
  unread: boolean;
}
export interface Message {
  from: 'me' | 'them';
  text: string;
}

export interface Driver {
  readInbox(accountId: string, limit: number): Promise<Thread[]>;
  readThread(accountId: string, username: string, limit: number): Promise<Message[]>;
  // Returns a short note when something was only partly done (for example, text sent but not the image).
  sendDm(accountId: string, username: string, text: string, imagePath?: string): Promise<string | undefined>;
  likePost(accountId: string, url: string): Promise<void>;
  close(): Promise<void>;
}

// Instagram showed a challenge or block page.
export class Blocked extends Error {}
// The saved session is gone.
export class NeedsLogin extends Error {}
// Failed before anything was sent, so it is safe to give the pacing slot back.
export class NotSent extends Error {}
