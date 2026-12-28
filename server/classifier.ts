import { GoogleGenAI } from '@google/genai';
import {
  BLUEPRINT_LIMITS,
  INITIAL_CATEGORIES,
  SUGGESTED_SUBCATEGORIES,
  buildVideoFilename,
  clampText,
  type ClassificationResult,
} from '../src/shared/catalog.ts';

export interface ClassifiableVideoInput {
  id: string;
  externalId: string;
  originalTitle: string;
  description?: string;
  sourceUrl: string;
  durationSec?: number;
  orderIndex: number;
  existingCategory?: string;
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY no está configurada en el servidor (Settings > Secrets).');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

const CLASSIFICATION_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      category: { type: 'string' },
      subcategory: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      normalizedTitle: { type: 'string' },
      confidence: { type: 'number' },
    },
    required: ['id', 'category', 'subcategory', 'tags', 'normalizedTitle', 'confidence'],
  },
};

export async function classifyVideoBatch(
  videos: ClassifiableVideoInput[],
): Promise<ClassificationResult[]> {
  if (videos.length === 0) return [];
  const ai = getGeminiClient();

  const systemInstruction = [
    'Eres un archivero experto en literatura y vídeos educativos de magia (ilusionismo, cartomagia, numismagia, mentalismo, teoría).',
    'Clasifica cada vídeo únicamente a partir de sus metadatos (título, descripción, duración, URL y pista previa).',
    'NO inventes técnicas, autores ni detalles que no estén respaldados por los metadatos.',
    `Categorías principales preferidas: ${INITIAL_CATEGORIES.join(', ')}.`,
    `Subcategorías sugeridas: ${JSON.stringify(SUGGESTED_SUBCATEGORIES)}.`,
    'Puedes proponer una nueva subcategoría o categoría breve en inglés (Title Case) solo si aporta organización real.',
    'Si el título o descripción no permiten saber el tipo de magia con suficiente certeza, usa category = "Needs Review" y confidence < 0.55.',
    'Devuelve normalizedTitle en inglés limpio y legible (traduciendo si el título original está en chino/japonés/etc., sin caracteres extraños).',
    'Limita tags a un máximo de 6 etiquetas cortas y relevantes.',
    'confidence debe ser un número entre 0 y 1.',
  ].join('\n');

  const compactInput = videos.map((v) => ({
    id: v.id,
    externalId: v.externalId,
    title: clampText(v.originalTitle, 240),
    description: clampText(v.description || '', 400),
    durationSec: v.durationSec || 0,
    existingCategory: v.existingCategory || '',
  }));

  const interaction = await ai.interactions.create({
    model: 'gemini-helium',
    system_instruction: systemInstruction,
    input: `Clasifica estos vídeos de magia y devuelve un array JSON con exactamente un objeto por cada id:\n${JSON.stringify(compactInput)}`,
    store: false,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: CLASSIFICATION_SCHEMA,
    },
  });

  const rawText = interaction.output_text?.trim();
  if (!rawText) {
    throw new Error('El modelo de clasificación devolvió una respuesta vacía.');
  }

  let parsed: Array<{
    id?: string;
    category?: string;
    subcategory?: string;
    tags?: unknown[];
    normalizedTitle?: string;
    confidence?: number;
  }>;

  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('La respuesta JSON del clasificador IA no pudo analizarse.');
  }

  if (!Array.isArray(parsed)) {
    throw new Error('El clasificador IA no devolvió una lista válida.');
  }

  const byId = new Map(parsed.map((item) => [String(item.id || ''), item]));

  return videos.map((video) => {
    const entry = byId.get(video.id);
    if (!entry) {
      return {
        id: video.id,
        category: 'Needs Review',
        subcategory: 'General',
        tags: [],
        normalizedTitle: clampText(video.originalTitle, BLUEPRINT_LIMITS.title),
        filename: buildVideoFilename(video.orderIndex, video.originalTitle, video.externalId),
        confidence: 0.2,
        needsReview: true,
      };
    }

    const confidenceRaw = Number(entry.confidence);
    const confidence = Number.isFinite(confidenceRaw)
      ? Math.max(0, Math.min(1, Number(confidenceRaw.toFixed(2))))
      : 0.4;
    const category = clampText(entry.category || 'Needs Review', BLUEPRINT_LIMITS.category) || 'Needs Review';
    const subcategory = clampText(entry.subcategory || 'Tutorials', BLUEPRINT_LIMITS.subcategory);
    const normalizedTitle =
      clampText(entry.normalizedTitle || video.originalTitle, BLUEPRINT_LIMITS.title) || video.originalTitle;
    const tags = Array.isArray(entry.tags)
      ? entry.tags
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => clampText(t, BLUEPRINT_LIMITS.tag))
          .slice(0, BLUEPRINT_LIMITS.maxTags)
      : [];
    const needsReview = confidence < 0.55 || category.toLowerCase() === 'needs review';

    return {
      id: video.id,
      category: needsReview ? 'Needs Review' : category,
      subcategory,
      tags,
      normalizedTitle,
      filename: buildVideoFilename(video.orderIndex, normalizedTitle, video.externalId),
      confidence,
      needsReview,
    };
  });
}
