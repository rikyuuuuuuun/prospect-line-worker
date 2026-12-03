// Inject only the platform base class. Import the actual Worker modules without rewriting them.
export async function resolve(specifier,context,nextResolve) {
  if(specifier==='cloudflare:workers') return {url:'data:text/javascript,export class DurableObject {constructor(ctx,env){this.ctx=ctx;this.env=env}}',shortCircuit:true};
  return nextResolve(specifier,context);
}
