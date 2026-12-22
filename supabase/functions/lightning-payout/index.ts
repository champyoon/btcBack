import { createEndpoint } from './endpoint.mjs';

Deno.serve(createEndpoint((name: string) => Deno.env.get(name)));
