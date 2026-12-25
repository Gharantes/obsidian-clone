# Assets page in the library

**Why:** browse or find a picture without remembering which book it's in.

**Design**
- An Assets button in the library's ribbon, above AI and Settings, swaps the book list for the page and back.
- One foldable section per book, in the library's order, all open at first; books without images are left out.
- The filter matches book title, folder or file name. Pictures and videos load as they scroll into sight.
- Clicking one shows it large on the same page (videos play), with an "Open book" button. Esc or a click outside closes it.

**Non-goals:** importing, renaming, moving or deleting from this page. Those stay in the book, since they also update its notes.

**Approaches**
- One call listing every book's images (chosen): simple and fast.
- Loading each book's own Assets page: those are tied to an open book.
- Clicking opens the book at the image: loses the scroll position and filter. The large view was picked instead.
