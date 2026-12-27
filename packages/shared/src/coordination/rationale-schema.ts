import { z } from "zod";

export const rationaleSchema = z.string().trim().min(1).max(1000);
