// Make a published key for an app that pushwork ships (`APPS` in src/apps.ts), from an
// identity that exists only while this runs. The key is the one secret kept, and it is meant
// to be public; with its owner gone, nobody can withdraw it, so a key is replaced by rotating.
//
//   node node_modules/tsx/dist/cli.mjs scripts/app-key.ts [--edit]

import { MemberedId, Power } from "@keyhive/keyhive";
import { inMemoryHive } from "../src/keyhive";

async function main(): Promise<void> {
	const edit = process.argv.includes("--edit");
	const hive = await inMemoryHive();
	const anyone = MemberedId.group(await hive.keyhive.generateGroup([]));
	const key = edit ? await hive.keyhive.issuePublishedKey(anyone, Power.edit()) : await hive.keyhive.publish(anyone);
	console.log(Buffer.from(key.toBytes()).toString("base64"));
}

main().catch(e => {
	console.error(e);
	process.exit(1);
});
