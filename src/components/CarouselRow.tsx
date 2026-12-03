import React, { useRef } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

interface CarouselRowProps {
  title: string;
  actionLabel?: string;
  onAction?: () => void;
  children: React.ReactNode;
  cardSize?: 'poster' | 'landscape' | 'ranked';
}

export const CarouselRow: React.FC<CarouselRowProps> = ({
  title,
  actionLabel,
  onAction,
  children,
  cardSize = 'poster',
}) => {
  const scrollerRef = useRef<HTMLDivElement>(null);

  const scrollBy = (direction: -1 | 1) => {
    const el = scrollerRef.current;
    if (!el) return;
    const distance = Math.max(300, el.clientWidth * 0.82);
    el.scrollBy({ left: direction * distance, behavior: 'smooth' });
  };

  const itemFlexBasis =
    cardSize === 'landscape'
      ? '[&>*]:w-[230px] sm:[&>*]:w-[270px] lg:[&>*]:w-[300px] [&>*]:shrink-0 [&>*]:snap-start'
      : cardSize === 'ranked'
        ? '[&>*]:w-[175px] sm:[&>*]:w-[205px] lg:[&>*]:w-[225px] [&>*]:shrink-0 [&>*]:snap-start'
        : '[&>*]:w-[140px] sm:[&>*]:w-[168px] lg:[&>*]:w-[192px] [&>*]:shrink-0 [&>*]:snap-start';

  return (
    <section className="group/row relative space-y-3">
      <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-4 px-4 sm:px-6 lg:px-12">
        <h2 className="font-display text-base sm:text-xl font-bold tracking-tight text-white">
          {title}
        </h2>
        {actionLabel && onAction && (
          <button
            type="button"
            onClick={onAction}
            className="text-xs font-medium text-[#b3b3b3] hover:text-white transition-colors whitespace-nowrap"
          >
            {actionLabel}
          </button>
        )}
      </div>

      <div className="relative mx-auto max-w-[1440px]">
        <button
          type="button"
          aria-label={`Scroll ${title} left`}
          onClick={() => scrollBy(-1)}
          className="hidden md:flex absolute left-1 lg:left-3 top-[38%] -translate-y-1/2 z-30 h-20 w-10 items-center justify-center rounded-md bg-black/70 text-white opacity-0 group-hover/row:opacity-100 hover:bg-black/90 transition-opacity"
        >
          <ChevronLeft className="h-6 w-6" />
        </button>

        <div
          ref={scrollerRef}
          className={`flex gap-3 sm:gap-3.5 overflow-x-auto snap-x snap-mandatory scrollbar-hide px-4 sm:px-6 lg:px-12 py-1 ${itemFlexBasis}`}
        >
          {children}
        </div>

        <button
          type="button"
          aria-label={`Scroll ${title} right`}
          onClick={() => scrollBy(1)}
          className="hidden md:flex absolute right-1 lg:right-3 top-[38%] -translate-y-1/2 z-30 h-20 w-10 items-center justify-center rounded-md bg-black/70 text-white opacity-0 group-hover/row:opacity-100 hover:bg-black/90 transition-opacity"
        >
          <ChevronRight className="h-6 w-6" />
        </button>
      </div>
    </section>
  );
};
