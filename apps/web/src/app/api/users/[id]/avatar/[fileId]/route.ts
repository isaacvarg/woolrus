import { serveAvatar } from "@/server/avatars";

export async function GET(
  request: Request,
  { params }: RouteContext<"/api/users/[id]/avatar/[fileId]">,
) {
  const { id, fileId } = await params;
  return serveAvatar(request, id, fileId);
}
