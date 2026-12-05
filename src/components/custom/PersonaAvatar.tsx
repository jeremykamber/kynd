"use client"

import * as React from "react"
import { cn } from "@/lib/utils"

export interface PersonaAvatarProps extends React.HTMLAttributes<HTMLDivElement> {
  name: string
  imageUrl?: string | null
  size?: "sm" | "md" | "lg" | "xl" | "2xl"
}

/**
 * Initials fallback for the avatar.
 *
 * Reads the first code point of each word, not `word[0]`: a name that starts
 * with an emoji ("🦊 Fox") is a surrogate pair, and indexing the string returns
 * half of it, which renders as a broken glyph. `Array.from` splits by code
 * point. Emoji are skipped in favour of a letter when the word has one, so
 * "🦊 Fox" reads as "F" rather than "🦊F"; a name with no letters at all
 * (emoji only) still shows its first code point. `Intl.Segmenter` would handle
 * grapheme clusters, but `Array.from` already keeps surrogate pairs whole and
 * the initials are capped at two characters. An empty name falls back to "?"
 * rather than an empty circle.
 */
function getInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return "?"
  const isLetter = (char: string) => /\p{L}/u.test(char)
  const initials = words
    .map((word) => Array.from(word).find(isLetter))
    .filter((char): char is string => Boolean(char))
    .slice(0, 2)
    .join("")
  // A name made only of emoji or symbols has no letters to start from; show
  // its first code point rather than an empty circle.
  if (initials.length === 0) return Array.from(words[0])[0] ?? "?"
  return initials.toUpperCase()
}

export function PersonaAvatar({
  name,
  imageUrl,
  size = "md",
  className,
  ...props
}: PersonaAvatarProps) {
  // A persona's avatar URL can 404 (expired generation result, deleted blob).
  // Fall back to initials instead of the browser's broken-image glyph.
  const [imageFailed, setImageFailed] = React.useState(false)
  const showImage = Boolean(imageUrl) && !imageFailed

  const sizeClasses = {
    sm: "h-8 w-8 text-xs",
    md: "h-12 w-12 text-sm",
    lg: "h-16 w-16 text-base",
    xl: "h-20 w-20 text-lg",
    "2xl": "h-28 w-28 text-xl"
  }

  return (
    <div
      className={cn(
        "relative flex shrink-0 overflow-hidden rounded-full border border-border bg-secondary",
        sizeClasses[size],
        className
      )}
      {...props}
    >
      {showImage ? (
        <img
          src={imageUrl ?? undefined}
          alt={name}
          onError={() => setImageFailed(true)}
          className="aspect-square h-full w-full object-cover"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center font-medium text-secondary-foreground">
          {getInitials(name)}
        </div>
      )}
    </div>
  )
}
