import { Suspense } from "react";
import { HarnessSettings } from "@/components/harness/harness-admin";

export const metadata = {title: "Harness 管理 · TeamHarness"};

export default function SettingsPage() {
    return <Suspense fallback={<p role="status">正在加载配置…</p>}><HarnessSettings /></Suspense>;
}
