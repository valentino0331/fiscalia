import { Router, Request, Response } from 'express';
import { db } from '../db';
import { contactMessages } from '../db/schema';
import { contactRateLimiter } from '../middleware/rateLimit';

export const contactRouter = Router();

// Expresión regular robusta para validación de formato de correo electrónico
const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

/**
 * POST /contact (y /api/contact)
 * Recepción pública de mensajes de contacto, sugerencias, consultas o problemas desde la landing page.
 * Incluye rate-limiting, validación estricta y trampa honeypot contra bots de spam.
 */
contactRouter.post('/', contactRateLimiter, async (req: Request, res: Response) => {
  try {
    const { email, message, name, hp_website, website } = req.body || {};

    // 1. Trampa Honeypot: si un bot completa campos ocultos, responder éxito sin persistir
    if (hp_website || website) {
      console.warn('[CONTACT BOT TRAP] Bot detectado enviando campo trampa honeypot:', { ip: req.ip });
      return res.status(200).json({
        success: true,
        message: 'Tu mensaje ha sido enviado correctamente. El equipo de Hardman lo revisará a la brevedad.',
      });
    }

    // 2. Validación de Correo Electrónico
    if (!email || typeof email !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'El correo electrónico es obligatorio.',
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    if (cleanEmail.length > 255 || !EMAIL_REGEX.test(cleanEmail)) {
      return res.status(400).json({
        success: false,
        error: 'Por favor, ingresa un correo electrónico válido.',
      });
    }

    // 3. Validación del Mensaje
    if (!message || typeof message !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'El contenido del mensaje es obligatorio.',
      });
    }

    const cleanMessage = message.trim();
    if (cleanMessage.length < 5) {
      return res.status(400).json({
        success: false,
        error: 'El mensaje debe contener al menos 5 caracteres descriptivos.',
      });
    }

    if (cleanMessage.length > 5000) {
      return res.status(400).json({
        success: false,
        error: 'El mensaje no puede exceder los 5,000 caracteres.',
      });
    }

    // Nombre opcional (hasta 120 caracteres)
    const cleanName = typeof name === 'string' && name.trim().length > 0
      ? name.trim().slice(0, 120)
      : null;

    // 4. Inserción segura en la base de datos Neon PostgreSQL
    const [inserted] = await db
      .insert(contactMessages)
      .values({
        email: cleanEmail,
        name: cleanName,
        message: cleanMessage,
        status: 'pending',
      })
      .returning();

    console.log(`[CONTACT] Nuevo mensaje de contacto recibido [ID: ${inserted?.id}] de: ${cleanEmail}`);

    return res.status(200).json({
      success: true,
      message: '¡Gracias por comunicarte! Tu mensaje ha sido registrado exitosamente y será revisado por el equipo de Hardman.',
    });
  } catch (error: any) {
    console.error('[CONTACT ERROR] Error al procesar mensaje de contacto:', error);
    return res.status(500).json({
      success: false,
      error: 'Ocurrió un problema temporal al guardar tu mensaje. Por favor intenta nuevamente en unos instantes.',
    });
  }
});
