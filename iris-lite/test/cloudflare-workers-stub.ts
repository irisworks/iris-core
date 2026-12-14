// Stands in for the "cloudflare:workers" module (it only exists inside workerd) so
// @cloudflare/computer can load in Node tests. Nothing here runs a Durable Object.
export class RpcTarget {}
export class WorkerEntrypoint {}
export class DurableObject {}
