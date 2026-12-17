import { fileStoreConformance, outboxStoreConformance, triageStoreConformance } from "@earful-dev/test-support";
import { MemoryFeedbackStore, MemoryFileStore } from "../src/testing.js";

triageStoreConformance("MemoryFeedbackStore", async () => new MemoryFeedbackStore());
outboxStoreConformance("MemoryFeedbackStore", async () => new MemoryFeedbackStore());
fileStoreConformance("MemoryFileStore", async () => new MemoryFileStore());
