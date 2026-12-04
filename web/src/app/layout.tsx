import type { Metadata } from "next";
import { AuthProvider } from "@/components/AuthProvider";
import "./globals.css";

export const metadata: Metadata = {
  title: "Commentum Portal",
  description: "Commentum account hub, developer apps, moderation, and control center.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="antialiased selection:bg-indigo-500/30 selection:text-indigo-100">
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
