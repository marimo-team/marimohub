import { z } from 'zod';
export const publishRequestReceipt = z.looseObject({ id: z.string(), review_url: z.string() });
