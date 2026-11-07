import { fileStoreConformance, triageStoreConformance } from "@feedback-relay/test-support";
import { MemoryFeedbackStore, MemoryFileStore } from "../src/testing.js";

triageStoreConformance("MemoryFeedbackStore", async () => new MemoryFeedbackStore());
fileStoreConformance("MemoryFileStore", async () => new MemoryFileStore());
