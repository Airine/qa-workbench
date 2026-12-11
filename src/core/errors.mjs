export class QaError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'QaError';
    this.status = status;
  }
}
