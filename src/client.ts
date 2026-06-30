import { Client, Connection } from '@temporalio/client';

let instance: Client | null = null;

// Singleton: Connection.connect() opens a long-lived gRPC channel.
// Calling this multiple times returns the same client.
export async function getTemporalClient(): Promise<Client> {
  if (!instance) {
    const connection = await Connection.connect({ address: 'localhost:7233' });
    instance = new Client({ connection, namespace: 'default' });
  }
  return instance;
}