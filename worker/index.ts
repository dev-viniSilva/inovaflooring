import { handleContact, type ContactEnv } from "./contact.ts";

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/contact") return handleContact(request, env);
    return Response.json({ error: "not_found" }, { status: 404 });
  },
} satisfies ExportedHandler<ContactEnv>;
