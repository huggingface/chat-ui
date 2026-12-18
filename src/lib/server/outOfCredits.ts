import type { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import { logger } from "$lib/server/logger";

/** lets a returning user see the notice before sending into another 402 */
export async function markOutOfCredits(
	userId: ObjectId,
	billingOrganization: string | undefined
): Promise<void> {
	const flag = { at: new Date(), ...(billingOrganization ? { billingOrganization } : {}) };
	await collections.users
		.updateOne({ _id: userId }, { $set: { outOfCredits: flag } })
		.catch((err) => logger.error(err, "[credits] could not mark user out of credits"));
}

export async function clearOutOfCredits(userId: ObjectId): Promise<void> {
	await collections.users
		.updateOne({ _id: userId, outOfCredits: { $exists: true } }, { $unset: { outOfCredits: "" } })
		.catch((err) => logger.error(err, "[credits] could not clear out-of-credits flag"));
}
