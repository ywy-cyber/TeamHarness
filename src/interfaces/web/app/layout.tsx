import type { Metadata } from "next";

import { Toaster } from "@/components/ui/sonner";
import "./globals.css";

export const metadata: Metadata = {
  title: "Agent Team · 对话",
  description: "本机多 Agent 协作 Harness：聊天原语、任务面板与工作交互流。",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" className="dark h-full">
      <body className="h-full overflow-hidden bg-background text-foreground antialiased">
        {children}
        <Toaster position="top-center" theme="dark" richColors closeButton />
      </body>
    </html>
  );
}
