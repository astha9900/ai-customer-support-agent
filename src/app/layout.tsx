import type { Metadata } from "next";
import { Fira_Code, Fira_Sans } from "next/font/google";
import Link from "next/link";
import { Icon } from "@/components/Icons";
import "./globals.css";

const firaSans = Fira_Sans({
  subsets: ["latin"],
  // Only the weights the UI actually uses — every extra weight is a preloaded font file.
  weight: ["400", "500", "600"],
  variable: "--font-fira-sans",
  display: "swap",
});

const firaCode = Fira_Code({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-fira-code",
  display: "swap",
});

export const metadata: Metadata = {
  title: "NovaCart — AI Refund Agent",
  description:
    "An AI customer support agent that approves or denies e-commerce refunds against a strict policy, with a live agent-reasoning dashboard.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${firaSans.variable} ${firaCode.variable}`}>
      <body className="min-h-dvh">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-info focus:px-4 focus:py-2 focus:text-on-accent"
        >
          Skip to main content
        </a>
        <header className="sticky top-0 z-30 border-b border-line bg-ground/85 backdrop-blur">
          <div className="mx-auto flex h-14 max-w-[1600px] items-center gap-6 px-4 sm:px-6">
            <Link href="/" className="flex items-center gap-2.5">
              <span className="grid size-8 place-items-center rounded-md bg-accent/15 text-accent ring-1 ring-accent/30">
                <Icon name="shield" className="size-4" />
              </span>
              <span className="font-semibold tracking-tight">NovaCart</span>
              <span className="hidden text-sm text-ink-faint sm:inline">Refund Agent</span>
            </Link>

            <nav aria-label="Primary" className="ml-auto flex items-center gap-1">
              <NavLink href="/" icon="chat" label="Customer chat" />
              <NavLink href="/admin" icon="activity" label="Admin dashboard" />
            </nav>
          </div>
        </header>
        <main id="main">{children}</main>
      </body>
    </html>
  );
}

function NavLink({
  href,
  icon,
  label,
}: {
  href: string;
  icon: "chat" | "activity";
  label: string;
}) {
  return (
    <Link
      href={href}
      className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-sm text-ink-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink"
    >
      <Icon name={icon} className="size-4" />
      <span className="hidden sm:inline">{label}</span>
    </Link>
  );
}
