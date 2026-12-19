"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, MapPin, RotateCw, Search, WifiOff, X } from "lucide-react";
import { searchPlaces, type PlaceResult } from "@/lib/api/safety";
import { loadPlaces } from "@/lib/places-local";
import { cn } from "@/components/ui/cn";

export function PlaceSearch({
  placeholder,
  onSelect,
  onClear,
  variant = "floating",
  icon,
  initialText = "",
  id = "place",
  labels,
}: {
  /** Messages for a failed search / no results (from dict.net). */
  labels: { searchFailed: string; noResults: string; retry: string };
  placeholder: string;
  onSelect: (place: PlaceResult) => void;
  onClear?: () => void;
  /** floating = glass bar over the map; inline = field inside a panel. */
  variant?: "floating" | "inline";
  icon?: ReactNode;
  initialText?: string;
  id?: string;
}) {
  const [text, setText] = useState(initialText);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setQuery(text.trim()), 300);
    return () => clearTimeout(t);
  }, [text]);

  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: ["places", query],
    queryFn: ({ signal }) => searchPlaces(query, signal),
    enabled: open && query.length >= 2,
    staleTime: 5 * 60_000,
    // The place list on the device answers most searches; an error means it couldn't load and
    // Photon failed too. One retry covers a patchy signal without hammering Photon (it throttles).
    retry: 1,
    // Run even with no connection: the saved place list answers offline.
    networkMode: "offlineFirst",
  });

  const searching = open && query.length >= 2;
  const results = searching ? (data ?? []) : [];
  const failed = searching && isError && !isFetching;
  const empty = searching && !isError && !isFetching && data !== undefined && data.length === 0;
  const listId = `${id}-results`;

  return (
    <div className="relative">
      <label
        className={cn(
          "flex items-center gap-2 px-4 transition-colors",
          variant === "floating"
            ? "h-12 rounded-2xl border border-line bg-glass shadow-soft backdrop-blur-xl focus-within:border-ink-3"
            : "h-11 rounded-xl border border-line bg-surface focus-within:border-accent",
        )}
      >
        {icon ?? <Search className="size-4 shrink-0 text-ink-3" aria-hidden />}
        <span className="sr-only">{placeholder}</span>
        <input
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setOpen(true);
          }}
          onFocus={() => {
            setOpen(true);
            void loadPlaces().catch(() => undefined); // download the place list while they type
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setOpen(false);
            if (e.key === "Enter" && results[0]) {
              onSelect(results[0]);
              setText(results[0].name);
              setOpen(false);
            }
          }}
          placeholder={placeholder}
          // The label shows focus (border colour), so the input itself needs no outline.
          className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-ink-3 focus-visible:outline-none"
          role="combobox"
          aria-expanded={results.length > 0}
          aria-controls={listId}
          autoComplete="off"
        />
        {isFetching && <Loader2 className="size-4 animate-spin text-ink-3" aria-hidden />}
        {text && !isFetching && (
          <button
            type="button"
            onClick={() => {
              setText("");
              onClear?.();
            }}
            className="text-ink-3 hover:text-ink"
          >
            <X className="size-4" aria-hidden />
            <span className="sr-only">Clear</span>
          </button>
        )}
      </label>

      {(failed || empty) && (
        <div
          role="status"
          className="absolute inset-x-0 top-full z-40 mt-1.5 rounded-2xl border border-line bg-surface px-4 py-3 text-sm text-ink-2 shadow-soft"
        >
          {failed ? (
            <span className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-2">
                <WifiOff className="size-4 shrink-0 text-ral-4" aria-hidden />
                {labels.searchFailed}
              </span>
              <button
                type="button"
                onClick={() => void refetch()}
                className="inline-flex items-center gap-1.5 rounded-full bg-surface-2 px-3 py-1.5 text-xs font-semibold text-accent"
              >
                <RotateCw className="size-3.5" aria-hidden />
                {labels.retry}
              </button>
            </span>
          ) : (
            labels.noResults
          )}
        </div>
      )}

      {results.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="absolute inset-x-0 top-full z-40 mt-1.5 overflow-hidden rounded-2xl border border-line bg-surface py-1 shadow-soft"
        >
          {results.map((place) => (
            <li key={place.id} role="option" aria-selected={false}>
              <button
                type="button"
                onClick={() => {
                  onSelect(place);
                  setText(place.name);
                  setOpen(false);
                }}
                className="flex w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-surface-2"
              >
                <MapPin className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{place.name}</span>
                  {place.context && <span className="block truncate text-xs text-ink-3">{place.context}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
