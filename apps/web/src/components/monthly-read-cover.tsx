import { monthlyCopy } from "@/lib/content";
import type { Locale } from "@/lib/i18n";
import type { PublicRead } from "@/server/monthly-read/publication";
import styles from "./monthly-read.module.css";
import { MonthlyReadCoverImage } from "./monthly-read-cover-image";

export function MonthlyReadCover({ locale, read, localPreview }: { locale: Locale; read: PublicRead; localPreview?: string | null }) {
  const hasCover = Boolean(localPreview || read.coverSrc || read.coverId);
  const imageAlt = `${read.title}, ${read.author}`;
  const coverLabel = hasCover ? imageAlt : `${monthlyCopy[locale].coverPlaceholder}: ${read.title}`;
  const placeholder = <>
    <span className={styles.caption}>{monthlyCopy[locale].coverPlaceholder}</span>
    <p className={styles.title}>{read.title}</p><span>{read.author}</span>
  </>;
  return <div className={`book-cover ${styles.cover}`} role="img" aria-label={coverLabel}>
    {localPreview ? <MonthlyReadCoverImage key={localPreview} localPreview={localPreview} fallback={placeholder} />
      : read.coverSrc ? <MonthlyReadCoverImage key={read.coverSrc} src={read.coverSrc} fallback={placeholder} />
        : read.coverId ? <MonthlyReadCoverImage key={`${read.period}-${read.coverId}`} coverId={read.coverId} period={read.period} fallback={placeholder} />
          : placeholder}
  </div>;
}
