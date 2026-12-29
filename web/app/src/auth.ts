// Who is logged in. The page knows only this small interface; Privy fills it in (privy.tsx).
import type { Wallet } from "./nostrax";
export interface Auth {
  ready: boolean;
  userId: string | null;
  login(): Promise<void>;
  logout(): Promise<void>;
  token(): Promise<string | null>;
  /** The user's own Stellar wallet; created on first use. */
  wallet(known: string | null): Promise<Wallet>;
}
const notReady = async () => {
  throw Error("Login is still loading. Please try again in a moment.");
};
export let auth: Auth = {
  ready: false,
  userId: null,
  login: notReady,
  logout: async () => {},
  token: async () => null,
  wallet: notReady,
};
const listeners = new Set<() => void>();
export function setAuth(next: Auth) {
  auth = next;
  listeners.forEach((f) => f());
}
export function onAuth(f: () => void) {
  listeners.add(f);
}
