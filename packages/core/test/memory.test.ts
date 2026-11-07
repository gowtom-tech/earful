import { fileStoreConformance, triageStoreConformance } from "@earful/test-support";
import { MemoryFeedbackStore, MemoryFileStore } from "../src/testing.js";

triageStoreConformance("MemoryFeedbackStore", async () => new MemoryFeedbackStore());
fileStoreConformance("MemoryFileStore", async () => new MemoryFileStore());
