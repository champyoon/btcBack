import { createDiagnostic } from './handler.mjs';

Deno.serve(createDiagnostic({ env: (name: string) => Deno.env.get(name) }));
