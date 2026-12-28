import { cn } from "@/lib/utils";

export function BrandMark({
  className,
  alt = "Amphis",
}: {
  className?: string;
  alt?: string;
}) {
  return (
    <img
      src="/amphis-logo.png"
      alt={alt}
      className={cn("rounded-md object-contain", className)}
    />
  );
}
