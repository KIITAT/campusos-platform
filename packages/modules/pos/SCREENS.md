# Screens

The till (`/m/pos/till`) and the print page (`/m/pos/print`) are host pages in the web checkout. The rest are declarative:

- `/` Today: the day's roll-up across registers
- `/till` Till: a link to the full-screen till
- `/kds` Kitchen: a link to the full-screen kitchen screen
- `/setup` POS setup: outlet, registers, staff, floors, tables, stations; outlet list and "Add outlet". With more than one outlet every declarative page has an outlet picker
- `/menu` Menu: items, variants, modifiers, combos, revision history
- `/orders` Orders and kitchen: open orders and kitchen tickets
- `/bills` Bills: search, bill detail, credit notes, refunds
- `/session` Register: open, cash movements, count, close, tender matching
- `/approvals` Approvals: requests waiting for a manager
- `/postings` Posting queue: exceptions, retry, retry on a date
- `/stock` Recipes and stock: low stock, recipes, wastage, stock count
- `/offline` Offline billing: the desktops' leases, offline bills with flags, and releasing a lost desktop
- `/reports` POS reports: sales, items, tenders, tax, number series with its set-aside numbers and gaps (and moving a series forward after a restore), food cost, stock, wastage, loyalty
