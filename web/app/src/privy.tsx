// Privy login (email or Google) and the user's own Stellar wallet. Loaded separately, so prices appear before the login code arrives.
import { useEffect, useRef } from "react";
import { PrivyProvider, useLogin, usePrivy, type User } from "@privy-io/react-auth";
import { useCreateWallet, useSignRawHash } from "@privy-io/react-auth/extended-chains";
import { setAuth } from "./auth";

function stellarAddress(user: User | null): string | null {
  for (const a of user?.linkedAccounts ?? []) {
    const w = a as { type: string; chainType?: string; address?: string };
    if (w.type === "wallet" && w.chainType === "stellar" && w.address) return w.address;
  }
  return null;
}
function Bridge() {
  const privy = usePrivy();
  const { createWallet } = useCreateWallet();
  const { signRawHash } = useSignRawHash();
  const wait = useRef<{ ok: () => void; no: (e: Error) => void } | null>(null);
  const user = useRef<User | null>(null);
  const { login } = useLogin({
    onComplete: (r) => {
      user.current = r.user;
      wait.current?.ok();
      wait.current = null;
    },
    onError: (code) => {
      wait.current?.no(
        Error(String(code) === "exited_auth_flow" ? "Login canceled." : "Login did not work. Please try again."),
      );
      wait.current = null;
    },
  });
  const now = useRef({ privy, login, createWallet, signRawHash });
  now.current = { privy, login, createWallet, signRawHash };
  user.current = privy.user ?? null;
  const id = privy.authenticated ? (privy.user?.id ?? null) : null;
  useEffect(() => {
    setAuth({
      ready: privy.ready,
      userId: id,
      login: () =>
        now.current.privy.authenticated
          ? Promise.resolve()
          : new Promise<void>((ok, no) => {
              wait.current = { ok, no };
              now.current.login();
            }),
      logout: () => now.current.privy.logout(),
      token: () => (id ? now.current.privy.getAccessToken() : Promise.resolve(null)),
      wallet: async (known) => {
        const address =
          known ??
          stellarAddress(user.current) ??
          (await now.current.createWallet({ chainType: "stellar" })).wallet.address;
        return {
          address,
          signHash: async (hash) =>
            (await now.current.signRawHash({ address, chainType: "stellar", hash: hash as `0x${string}` })).signature,
        };
      },
    });
  }, [privy.ready, id]);
  return null;
}
export default function Privy({ appId }: { appId: string }) {
  return (
    <PrivyProvider
      appId={appId}
      config={{
        loginMethods: ["email", "google"],
        appearance: { theme: "dark", accentColor: "#fdda24", logo: "/454.png" },
        embeddedWallets: {
          showWalletUIs: false,
          ethereum: { createOnLogin: "off" },
          solana: { createOnLogin: "off" },
        },
      }}
    >
      <Bridge />
    </PrivyProvider>
  );
}
