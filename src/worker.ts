import { Worker } from '@temporalio/worker';
import { createActivities } from './activities';
import { MockInventoryProvider } from './providers/MockInventoryProvider';
import { MockPaymentProvider } from './providers/MockPaymentProvider';
import { TimelineStore } from './timeline/store';

const TASK_QUEUE = 'booking-service';

async function run(): Promise<void> {
  const store = new TimelineStore('./booking.db');
  const inventory = new MockInventoryProvider();
  const payment = new MockPaymentProvider();

  const worker = await Worker.create({
    taskQueue: TASK_QUEUE,
    workflowsPath: require.resolve('./workflows/bookingWorkflow'),
    activities: createActivities(inventory, payment, store),
  });

  console.log(`Worker started, polling task queue: ${TASK_QUEUE}`);
  await worker.run();
}

run().catch(err => {
  console.error('Worker failed to start:', err);
  process.exit(1);
});
