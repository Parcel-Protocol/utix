import { describe, expect, it } from "vitest";
import {
  createMemoryCheckpointStore,
  processBoundedBatch,
  type BatchItem,
  type BatchProcessor,
  type BatchSource,
  type BatchStreamReader
} from "@/core/batch";
import { err, ok } from "@/core/result/result";

const items: BatchItem[] = Array.from({ length: 30 }, (_, i) => ({ id: `item-${i + 1}` }));

const reader: BatchStreamReader<BatchItem> = async (cursor, limit = 10) => {
  const start = cursor ? Number(cursor) : 0;
  const next = start + limit;
  return { items: items.slice(start, next), nextCursor: String(next), hasMore: next < items.length };
};

const sources: [string, BatchSource<BatchItem>][] = [
  ["array", items],
  ["reader", reader]
];

describe.each(sources)("resuming a halted batch (%s source)", (_name, source) => {
  it("completes once the failing item is repaired, without double counting", async () => {
    const checkpointStore = createMemoryCheckpointStore();
    let broken = true;
    const processor: BatchProcessor<BatchItem, boolean> = {
      processItem: (item) => (broken && item.id === "item-15" ? err("bad_record") : ok(true))
    };
    const options = { batchSize: 10, checkpointStore };

    const first = await processBoundedBatch("repair", source, processor, options);
    expect(first.ok && first.value.status).toBe("halted");
    const saved = await checkpointStore.getCheckpoint("repair");
    expect(saved).toMatchObject({ processedCount: 10, succeededCount: 10, failedCount: 0 });

    broken = false;
    const second = await processBoundedBatch("repair", source, processor, options);
    expect(second.ok && second.value).toMatchObject({
      status: "completed",
      processedCount: 30,
      succeededCount: 30,
      failedCount: 0
    });
  });
});
