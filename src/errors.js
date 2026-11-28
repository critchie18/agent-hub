/** A problem the user (or agent) can fix; printed without a stack trace. */
export class HubError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HubError';
  }
}
