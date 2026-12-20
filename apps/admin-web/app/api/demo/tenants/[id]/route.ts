import { handleDemo } from '@/lib/demo-bff';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

export const DELETE = async (request: Request, ctx: Ctx) =>
  handleDemo(request, { method: 'DELETE', tail: encodeURIComponent((await ctx.params).id) });
