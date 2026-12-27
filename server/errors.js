// An error whose message is meant for the person, with its HTTP status.
export class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
