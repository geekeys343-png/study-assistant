/**
 * generate-fixtures.mjs
 *
 * Generates sample.pdf and sample.pptx for use in Task 4 (file-converter tests),
 * Task 5 (ingest spoke tests), and Task 9 (e2e tests).
 *
 * Run:  node tests/fixtures/generate-fixtures.mjs
 *       (or: npm run generate-fixtures)
 *
 * Re-runnable: overwrites existing files.
 *
 * --- sample.pdf content summary (for downstream test assertions) ---
 *   Title: "Introduction to Business Studies"
 *   Sections (H2-equivalent bold headings):
 *     1. "What Is a Market?" (~120 words)
 *     2. "Supply and Demand" (~130 words)
 *     3. "Consumer Behaviour" (~130 words)
 *     4. "Market Structures" (~130 words)
 *   Total: ~520 words across 4 logical sections
 *
 * --- sample.pptx content summary (for downstream test assertions) ---
 *   5 slides:
 *     Slide 1 — Title slide: "Introduction to Business Studies"
 *     Slide 2 — "What Is a Market?" + body bullets; speaker note: "Ask students for examples."
 *     Slide 3 — "Supply and Demand" + body bullets; speaker note: "Draw the S&D diagram."
 *     Slide 4 — "Consumer Behaviour" + body bullets; no speaker note
 *     Slide 5 — "Market Structures" + body bullets; speaker note: "Cover monopoly last."
 */

import { createWriteStream } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// PDF generation via pdfkit
// ---------------------------------------------------------------------------
async function generatePdf() {
  const { default: PDFDocument } = await import('pdfkit');
  const outPath = path.join(__dirname, 'sample.pdf');
  const doc = new PDFDocument({ margin: 60 });
  const stream = createWriteStream(outPath);
  doc.pipe(stream);

  // Title
  doc.fontSize(22).font('Helvetica-Bold').text('Introduction to Business Studies', { align: 'center' });
  doc.moveDown(1);

  const sections = [
    {
      heading: 'What Is a Market?',
      body: `A market is any arrangement that brings together buyers and sellers of a particular good, service, or resource. Markets can be physical places, such as a local fruit-and-vegetable stall, or virtual spaces such as an online retail platform. The key feature of a market is that it creates a mechanism through which prices are determined and transactions take place. Economists study markets to understand how scarce resources are allocated across competing uses. In a free market, prices rise when demand exceeds supply, sending a signal to producers to increase output. When supply exceeds demand, prices fall, signalling producers to cut back. This self-correcting mechanism is often called the price mechanism or the invisible hand, a term coined by Adam Smith in The Wealth of Nations.`,
    },
    {
      heading: 'Supply and Demand',
      body: `Supply and demand is the foundational model of market economics. Demand refers to the quantity of a good or service that consumers are willing and able to purchase at various prices during a given period. The law of demand states that, all else being equal, a rise in price leads to a fall in quantity demanded — this is represented by a downward-sloping demand curve. Supply refers to the quantity producers are willing and able to sell at various prices. The law of supply states that a higher price incentivises greater production, giving an upward-sloping supply curve. Market equilibrium occurs where the quantity demanded equals the quantity supplied. Any shock — such as a change in consumer income, technology, or input costs — shifts one or both curves, leading to a new equilibrium price and quantity.`,
    },
    {
      heading: 'Consumer Behaviour',
      body: `Consumer behaviour is the study of how individuals make purchasing decisions. Classical economics assumes that consumers are rational actors who seek to maximise utility — the satisfaction derived from consuming goods and services. Utility theory suggests that consumers allocate spending across goods until the marginal utility per pound spent is equal across all goods. In practice, however, consumers are subject to cognitive biases and heuristics. Behavioural economics, pioneered by researchers such as Kahneman and Thaler, documents systematic departures from rationality. Key concepts include loss aversion (losses loom larger than equivalent gains), present bias (over-weighting immediate rewards), and anchoring (over-relying on the first piece of information encountered). Marketers exploit these biases through pricing strategies, product bundling, and default options.`,
    },
    {
      heading: 'Market Structures',
      body: `Market structure describes the degree of competition within an industry and influences the pricing power and behaviour of firms. The four main market structures are: perfect competition, monopolistic competition, oligopoly, and monopoly. In perfect competition, many identical firms sell a homogeneous product at a market-determined price; no single firm can influence the price. Monopolistic competition is similar but firms sell differentiated products and have some price-setting ability. In an oligopoly, a small number of large firms dominate the market and their decisions are interdependent — game theory is used to analyse their strategic behaviour. A monopoly is a market with a single seller who faces no close substitutes; the monopolist is a price-maker and can earn supernormal profit in the long run. Governments often regulate monopolies to protect consumers.`,
    },
  ];

  for (const section of sections) {
    doc.fontSize(16).font('Helvetica-Bold').text(section.heading);
    doc.moveDown(0.4);
    doc.fontSize(12).font('Helvetica').text(section.body, { align: 'justify' });
    doc.moveDown(1.5);
  }

  doc.end();

  await new Promise((resolve, reject) => {
    stream.on('finish', resolve);
    stream.on('error', reject);
  });

  console.log(`Generated: ${outPath}`);
}

// ---------------------------------------------------------------------------
// PPTX generation via pptxgenjs
// ---------------------------------------------------------------------------
async function generatePptx() {
  const { default: PptxGenJS } = await import('pptxgenjs');
  const outPath = path.join(__dirname, 'sample.pptx');

  const prs = new PptxGenJS();
  prs.layout = 'LAYOUT_WIDE';

  // Slide 1 — Title slide
  {
    const slide = prs.addSlide();
    slide.addText('Introduction to Business Studies', {
      x: 1, y: 2, w: 10, h: 1.5,
      fontSize: 36, bold: true, align: 'center', color: '003366',
    });
    slide.addText('A Foundation Course in Economics and Markets', {
      x: 1, y: 3.8, w: 10, h: 0.8,
      fontSize: 20, align: 'center', color: '444444',
    });
    // No speaker note on title slide
  }

  // Slide 2 — What Is a Market?
  {
    const slide = prs.addSlide();
    slide.addText('What Is a Market?', {
      x: 0.5, y: 0.4, w: 11, h: 0.8,
      fontSize: 28, bold: true, color: '003366',
    });
    slide.addText([
      { text: '• An arrangement bringing together buyers and sellers\n' },
      { text: '• Can be physical (market stall) or virtual (e-commerce)\n' },
      { text: '• Prices are determined by the interaction of buyers and sellers\n' },
      { text: '• The price mechanism allocates scarce resources\n' },
      { text: '• "Invisible hand" — Adam Smith, The Wealth of Nations\n' },
    ], {
      x: 0.5, y: 1.5, w: 11, h: 4,
      fontSize: 18, color: '222222',
    });
    slide.addNotes('Ask students for examples of markets they use every day — supermarkets, app stores, labour market.');
  }

  // Slide 3 — Supply and Demand
  {
    const slide = prs.addSlide();
    slide.addText('Supply and Demand', {
      x: 0.5, y: 0.4, w: 11, h: 0.8,
      fontSize: 28, bold: true, color: '003366',
    });
    slide.addText([
      { text: '• Demand: quantity consumers willing & able to buy at each price\n' },
      { text: '• Law of demand: price ↑ → quantity demanded ↓ (downward slope)\n' },
      { text: '• Supply: quantity producers willing & able to sell at each price\n' },
      { text: '• Law of supply: price ↑ → quantity supplied ↑ (upward slope)\n' },
      { text: '• Equilibrium: where Qd = Qs — the "market-clearing" price\n' },
    ], {
      x: 0.5, y: 1.5, w: 11, h: 4,
      fontSize: 18, color: '222222',
    });
    slide.addNotes('Draw the supply and demand diagram on the whiteboard. Shift one curve to demonstrate comparative statics.');
  }

  // Slide 4 — Consumer Behaviour
  {
    const slide = prs.addSlide();
    slide.addText('Consumer Behaviour', {
      x: 0.5, y: 0.4, w: 11, h: 0.8,
      fontSize: 28, bold: true, color: '003366',
    });
    slide.addText([
      { text: '• Classical model: rational consumers maximise utility\n' },
      { text: '• Marginal utility: extra satisfaction from one more unit\n' },
      { text: '• Behavioural economics: systematic deviations from rationality\n' },
      { text: '• Loss aversion: losses hurt more than equivalent gains\n' },
      { text: '• Present bias, anchoring, and default effects\n' },
    ], {
      x: 0.5, y: 1.5, w: 11, h: 4,
      fontSize: 18, color: '222222',
    });
    // No speaker note on this slide (intentional — tests should handle missing notes)
  }

  // Slide 5 — Market Structures
  {
    const slide = prs.addSlide();
    slide.addText('Market Structures', {
      x: 0.5, y: 0.4, w: 11, h: 0.8,
      fontSize: 28, bold: true, color: '003366',
    });
    slide.addText([
      { text: '• Perfect competition: many firms, homogeneous product, price-taker\n' },
      { text: '• Monopolistic competition: differentiated products, some pricing power\n' },
      { text: '• Oligopoly: few dominant firms, strategic interdependence, game theory\n' },
      { text: '• Monopoly: single seller, price-maker, supernormal profit possible\n' },
      { text: '• Governments regulate monopolies to protect consumer welfare\n' },
    ], {
      x: 0.5, y: 1.5, w: 11, h: 4,
      fontSize: 18, color: '222222',
    });
    slide.addNotes('Cover monopoly last — leads naturally into the next lecture on regulation and competition policy.');
  }

  await prs.writeFile({ fileName: outPath });
  console.log(`Generated: ${outPath}`);
}

// ---------------------------------------------------------------------------
// Run both generators
// ---------------------------------------------------------------------------
try {
  await generatePdf();
  await generatePptx();
  console.log('Fixtures generated successfully.');
} catch (err) {
  console.error('Fixture generation failed:', err.message || err);
  process.exit(1);
}
