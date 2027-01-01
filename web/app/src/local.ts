// Login of a private copy on your own computer: no email, no Privy. A Stellar wallet and a random login secret are made here and stay in this browser. Test dollars only.
import * as ed from "@noble/ed25519";
import { setAuth } from "./auth";
import { hex, unhex } from "./nostrax"; // also gives ed25519 its hash function

const STORE = "nostrax-local";
interface Saved {
  secret: string;
  seed: string;
  in: boolean;
}
/** A Stellar address: version byte, public key and CRC16, written in base32. */
export function stellarAddress(key: Uint8Array): string {
  const b = [6 << 3, ...key];
  let crc = 0;
  for (const x of b) {
    crc ^= x << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  b.push(crc & 255, crc >> 8);
  return b
    .map((x) => x.toString(2).padStart(8, "0"))
    .join("")
    .match(/.{5}/g)!
    .map((x) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(x, 2)])
    .join("");
}
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
function saved(): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? "");
    if (/^[0-9a-f]{64}$/.test(s.secret) && /^[0-9a-f]{64}$/.test(s.seed)) return s;
  } catch {
    /* first visit */
  }
  return { secret: random(), seed: random(), in: false };
}
export async function startLocal() {
  const me = saved(),
    seed = unhex(me.seed),
    address = stellarAddress(ed.getPublicKey(seed));
  let last: { at: number; userId: string; token: string } | null = null;
  const ask = async () => {
    if (last && Date.now() - last.at < 1_800_000) return last;
    const r = await fetch("/api/local/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: me.secret }) });
    if (!r.ok) throw Error("Login did not work. Please try again.");
    const x = await r.json();
    return (last = { at: Date.now(), userId: x.userId, token: x.token });
  };
  const keep = (on: boolean) => {
    me.in = on;
    localStorage.setItem(STORE, JSON.stringify(me));
  };
  const show = (userId: string | null) =>
    setAuth({
      ready: true,
      userId,
      login: async () => {
        const { userId } = await ask();
        keep(true);
        show(userId);
      },
      logout: async () => {
        keep(false);
        show(null);
      },
      token: async () => (userId ? (await ask()).token : null),
      wallet: async () => ({ address, signHash: async (h) => hex(ed.sign(unhex(h), seed)) }),
    });
  show(me.in ? (await ask()).userId : null);
}
