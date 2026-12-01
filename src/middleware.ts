import { NextRequest, NextResponse } from "next/server";

/**
 * Task 18: dsh 的 Web Worker / 未拦截上下文（shim 只覆盖主文档的 fetch/XHR/
 * script.src）会以 origin-root 绝对路径调用 dsh API —— 例如
 * /api/credentials/describe、/api/session/modelCatalog、/open-in-app/apps。
 * 这些请求经公网网关落到 Next 面板（:3000）时 404。
 *
 * 把它们改写到 /dsh 代理路由（proxyDshRequest：loopback 会话、401/403 自愈、
 * authority 绑定全部内建）。面板自有 API 命名空间 /api/dsh/* 不在此列。
 */
export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (pathname === "/api" || pathname.startsWith("/api/dsh")) {
    return NextResponse.next();
  }
  const url = req.nextUrl.clone();
  url.pathname = `/dsh${pathname}`;
  return NextResponse.rewrite(url);
}

export const config = {
  matcher: ["/api/:path*", "/open-in-app/:path*"],
};
