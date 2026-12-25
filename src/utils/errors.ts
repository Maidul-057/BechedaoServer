export class AppError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

export const badRequest = (message: string) => new AppError(400, message);
export const forbidden = (message = "You do not have access to this.", code?: string) => new AppError(403, message, code);
export const notFound = (what = "Resource") => new AppError(404, `${what} not found.`);
export const conflict = (message: string) => new AppError(409, message);
