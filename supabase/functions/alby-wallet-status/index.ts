import { finalizeEvent, verifyEvent, nip44 } from 'npm:nostr-tools@2.17.0';
import { createHandler } from './handler.mjs';
import { createWalletReader } from './nwc.mjs';

Deno.serve(createHandler({
  env: (name: string) => Deno.env.get(name),
  readWallet: createWalletReader({ crypto: { finalizeEvent, verifyEvent, nip44 } }),
}));
