import { createWalletClient, custom, getAddress, type Address, type EIP1193Provider } from "viem";
import { base, baseSepolia } from "viem/chains";
import { call } from "./api.ts";
import type { PaymentSigner } from "./pay.ts";
import { saveSession, type Session } from "./session.ts";

export interface BrowserWallet {
  id: string;
  name: string;
  provider: EIP1193Provider;
}

/** Wallets installed in this browser (EIP-6963, or the older window.ethereum). */
export async function findWallets(): Promise<BrowserWallet[]> {
  const found = new Map<string, BrowserWallet>();
  const onAnnounce = (event: Event) => {
    const { info, provider } = (event as CustomEvent<{ info: { rdns: string; name: string }; provider: EIP1193Provider }>)
      .detail;
    found.set(info.rdns, { id: info.rdns, name: info.name, provider });
  };
  window.addEventListener("eip6963:announceProvider", onAnnounce);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  window.removeEventListener("eip6963:announceProvider", onAnnounce);
  const legacy = (window as { ethereum?: EIP1193Provider }).ethereum;
  if (found.size === 0 && legacy) found.set("injected", { id: "injected", name: "Browser wallet", provider: legacy });
  return [...found.values()];
}

export async function signIn(apiUrl: string, wallet: BrowserWallet): Promise<void> {
  const client = createWalletClient({ transport: custom(wallet.provider) });
  const [account] = await client.requestAddresses();
  if (!account) throw new Error("The wallet did not share an address");
  const { message } = await call<{ message: string }>(apiUrl, "/v1/auth/challenge", {
    method: "POST",
    body: { wallet: account },
  });
  const signature = await client.signMessage({ account, message });
  const session = await call<Session>(apiUrl, "/v1/auth/token", { method: "POST", body: { message, signature } });
  saveSession({ ...session, walletId: wallet.id });
}

/** Lets x402 ask the signed-in wallet for a payment signature. */
export async function paymentSigner(session: Session, chainId: number): Promise<PaymentSigner> {
  const wallet = (await findWallets()).find((w) => w.id === session.walletId);
  if (!wallet) throw new Error("Sign in with a browser wallet to pay");
  const chain = chainId === base.id ? base : baseSepolia;
  const client = createWalletClient({ chain, transport: custom(wallet.provider) });
  const accounts = await client.requestAddresses();
  const account = accounts.find((a) => a.toLowerCase() === session.wallet);
  if (!account) throw new Error(`Switch your wallet to ${getAddress(session.wallet)}`);
  if ((await client.getChainId()) !== chainId) {
    await client.switchChain({ id: chainId }).catch(async (error: { code?: number }) => {
      if (error.code === 4001) throw error;
      await client.addChain({ chain });
    });
  }
  return {
    address: account as Address,
    signTypedData: (data) =>
      client.signTypedData({ ...data, account } as unknown as Parameters<typeof client.signTypedData>[0]),
  };
}
