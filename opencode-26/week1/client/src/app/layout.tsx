
import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { ClerkProvider } from "@clerk/nextjs";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "SubSentry",
  description: "Subscription tracking dashboard",
};

// Use a fallback key only during CI builds.
// Never use this key for real authentication.
const configuredPublishableKey =
  process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;

const isPlaceholderKey =
  !configuredPublishableKey ||
  /placeholder/i.test(configuredPublishableKey);

const publishableKey =
  process.env.CI === "true" && isPlaceholderKey
    ? "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k"
    : configuredPublishableKey;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <ClerkProvider publishableKey={publishableKey}>
          {children}
        </ClerkProvider>
      </body>
    </html>
  );
}
