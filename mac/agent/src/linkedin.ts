// Drives linkedin.com in the account's own Chrome, and turns li_ jobs into steps.
import type { Site } from './sessions.ts';
import { createSessions, type DriverOptions } from './sessions.ts';
import type { LiDriver } from './driver.ts';
import * as li from './li-steps.ts';

export const LINKEDIN: Site = {
  id: 'linkedin',
  name: 'LinkedIn',
  url: li.LI,
  loginUrl: `${li.LI}/login`,
  cookie: 'li_at',
  signedIn: li.signedInUsername,
  signingIn: li.signingIn,
  verify: li.verifyIdentity,
};

export function createLinkedInDriver(opts: DriverOptions = {}): LiDriver {
  const { run, owner, expectOwner, stop, close } = createSessions(LINKEDIN, opts);
  return {
    expectOwner,
    findPeople: (id, query, limit) => run(id, (p) => li.findPeople(p, query, limit)),
    readInbox: (id, limit) => run(id, (p) => li.readInbox(p, limit)),
    readThread: (id, username, limit) => run(id, (p) => li.readThread(p, username, limit)),
    sendDm: (id, username, text, file) => run(id, (p) => li.sendDm(p, username, text, file)),
    connect: (id, username, note) => run(id, (p) => li.connect(p, username, note)),
    withdrawInvite: (id, username) => run(id, (p) => li.withdrawInvite(p, username)),
    readInvites: (id, limit, sent) => run(id, (p) => li.readInvites(p, limit, sent)),
    acceptInvite: (id, username) => run(id, (p) => li.acceptInvite(p, username)),
    post: (id, text, files) => run(id, (p) => li.post(p, text, files)),
    deletePost: (id, url) => run(id, (p) => li.deletePost(p, url)),
    comment: (id, url, text) => run(id, (p) => li.comment(p, owner(id).toLowerCase(), url, text)),
    deleteComment: (id, url, text) => run(id, (p) => li.deleteComment(p, owner(id).toLowerCase(), url, text)),
    setLike: (id, url, on) => run(id, (p) => li.setLike(p, url, on)),
    repost: (id, url, text) => run(id, (p) => li.repost(p, url, text)),
    stop,
    close,
  };
}
