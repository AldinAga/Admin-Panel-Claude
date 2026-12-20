import { handleDemo } from '@/lib/demo-bff';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

export const POST = async (request: Request, ctx: Ctx) =>
  handleDemo(request, { method: 'POST', tail: `${encodeURIComponent((await ctx.params).id)}/reset` });
