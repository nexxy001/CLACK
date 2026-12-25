/** Prints an access token for a wallet, signed with the server's own secret. For local testing. */
import { isAddress } from "viem";
import { AuthService } from "../src/auth.ts";
import { loadApiConfig } from "../src/config.ts";
import { loadRepositoryEnv } from "../src/env.ts";
import { Signer } from "../src/signing.ts";

const wallet = process.argv[2];
if (!wallet || !isAddress(wallet, { strict: false })) {
  console.error("Usage: pnpm --filter @clack/api token 0xYourWallet");
  process.exit(1);
}
loadRepositoryEnv();
const config = loadApiConfig();
if (config.production) throw new Error("Not available in production");
const auth = new AuthService({
  config,
  signer: new Signer(config.apiSecret),
  db: undefined as never,
  chain: undefined as never,
});
console.log(auth.accessToken(wallet).accessToken);
