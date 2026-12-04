// The only HTTP a visitor's office may ask of the owner's: read-only GETs for what the windows of a
// shared floor show (a PR or issue, a task's changes and its pull requests' review comments, an attachment, a whiteboard picture, a wall
// picture, a changed picture, the bookshelf). The router enforces this for every visitor request (ahead of the routes), and the
// tunnel (httpgate.ts) checks the path again before it even makes the request.
const ALLOWED = [
  /^\/api\/gh\/(pull|issue|labels|pull\/diff|pull\/card)$/,
  /^\/api\/kanban\/tasks\/\d{1,12}\/(changes|commits|commit|uncommitted|branches|reports|pr-comments)$/,
  /^\/api\/kanban\/tasks\/\d{1,12}\/reports\/[^/]{1,200}$/,
  /^\/api\/kanban\/tasks\/\d{1,12}\/images$/,
  /^\/api\/kanban\/tasks\/\d{1,12}\/images\/(?:[a-z0-9-]{1,40}\/)?[^/]{1,200}$/,
  /^\/api\/kanban\/attachments\/[A-Za-z0-9_-]{1,64}$/,
  /^\/api\/whiteboard\/file$/,
  /^\/api\/image$/,
  /^\/api\/changes\/file$/,
  /^\/api\/docs(\/file|\/picture)?$/,
];

/** Whether a visitor may make this request (`pathname` decoded). */
export const visitorPath = (method: string | undefined, pathname: string): boolean => method === 'GET' && ALLOWED.some((re) => re.test(pathname));
