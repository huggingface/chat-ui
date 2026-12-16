import { MongoInvalidArgumentError, MongoServerError } from "mongodb";

export const TOO_LARGE_ERROR =
	"This conversation has grown too large to save, so the work from this turn could not be kept. " +
	"Start a new conversation to continue.";

/**
 * A conversation write MongoDB will refuse however often it is retried. Matched
 * on `code`: an update's write error carries no `codeName`.
 */
export function isDocumentTooLarge(err: unknown): boolean {
	if (err instanceof MongoServerError) {
		// 10334 BSONObjectTooLarge (the document, or the command carrying it);
		// 17419 an update whose result would outgrow the limit.
		return err.code === 10334 || err.code === 17419;
	}
	if (err instanceof MongoInvalidArgumentError) {
		return /larger than the maximum size/i.test(err.message);
	}
	// bson serialises into a fixed 17 MiB buffer and overruns it with Node's own
	// bounds error, before the driver's size checks run.
	return err instanceof RangeError && "code" in err && err.code === "ERR_OUT_OF_RANGE";
}
