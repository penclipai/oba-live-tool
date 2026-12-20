import { AudioLines, Film } from 'lucide-react'
import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { type AssetPosterFit, assetPosterFit } from './recorderModel'

interface AssetPosterProps {
  src: string
  alt: string
  width: number
  height: number
  audio?: boolean
}

/**
 * The picture inside a 9:16 grid tile. Portrait frames fill the tile; frames
 * far from 9:16 are shown whole over a blurred copy of themselves, so the
 * grid keeps one tile shape without cropping a landscape recording to a strip.
 */
export function AssetPoster({ src, alt, width, height, audio = false }: AssetPosterProps) {
  // The thumbnail is what is drawn, so once it loads its own size decides the fit.
  // A rotated phone video can report its unrotated size in the probed metadata.
  const [measured, setMeasured] = useState<{ src: string; fit: AssetPosterFit } | null>(null)
  const [failedSrc, setFailedSrc] = useState('')

  useEffect(() => {
    setFailedSrc(current => (current && current !== src ? '' : current))
  }, [src])

  if (!src || failedSrc === src) {
    const Icon = audio ? AudioLines : Film
    return (
      <div
        className="flex h-full w-full items-center justify-center text-muted-foreground"
        data-poster-fit="none"
      >
        <Icon className="h-7 w-7 opacity-40" />
      </div>
    )
  }

  const fit = measured?.src === src ? measured.fit : assetPosterFit(width, height)
  const contained = fit === 'contain'

  return (
    <div className={cn('h-full w-full', contained && 'bg-zinc-900')} data-poster-fit={fit}>
      {contained && (
        <img
          src={src}
          alt=""
          aria-hidden="true"
          draggable={false}
          loading="lazy"
          decoding="async"
          className="absolute inset-0 h-full w-full scale-125 object-cover opacity-50 blur-xl"
        />
      )}
      <img
        src={src}
        alt={alt}
        draggable={false}
        loading="lazy"
        decoding="async"
        onLoad={e => {
          const { naturalWidth, naturalHeight } = e.currentTarget
          setMeasured({ src, fit: assetPosterFit(naturalWidth, naturalHeight) })
        }}
        onError={() => setFailedSrc(src)}
        className={cn(
          'relative h-full w-full transition-transform duration-200 ease-out group-hover:scale-[1.03] motion-reduce:transition-none motion-reduce:group-hover:scale-100',
          contained ? 'object-contain' : 'object-cover',
        )}
      />
    </div>
  )
}
