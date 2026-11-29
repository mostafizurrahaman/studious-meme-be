import cron from 'node-cron';
import colors from 'colors';
import { ProductModel } from './modules/Product/product.model';
import { deleteImageByUrl } from './lib';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export const cleanupExpiredTrashProducts = async () => {
  try {
    const cutoffDate = new Date(Date.now() - THIRTY_DAYS_MS);

    const expiredProducts = await ProductModel.find({
      isDeleted: true,
      deletedAt: { $lte: cutoffDate },
    });

    if (!expiredProducts.length) {
      return;
    }

    console.log(
      colors.yellow(
        `[CRON] Found ${expiredProducts.length} expired product(s) in trash older than 30 days. Permanently deleting...`,
      ),
    );

    for (const product of expiredProducts) {
      if (product.images && product.images.length > 0) {
        await Promise.allSettled(
          product.images.map(url => deleteImageByUrl(url)),
        );
      }
      await ProductModel.findByIdAndDelete(product._id);
    }

    console.log(
      colors.green(
        `[CRON] Successfully purged ${expiredProducts.length} expired product(s).`,
      ),
    );
  } catch (error) {
    console.error(colors.red('[CRON] Error during trash cleanup:'), error);
  }
};

export const initCronJobs = () => {
  // Run once on server startup to clean up any overdue items immediately
  void cleanupExpiredTrashProducts();

  // Runs every day at 00:00 (Midnight)
  cron.schedule('0 0 * * *', async () => {
    console.log(colors.cyan('[CRON] Running daily trash cleanup task...'));
    await cleanupExpiredTrashProducts();
  });

  console.log(
    colors.cyan('[CRON] Daily 30-day trash cleanup cron job scheduled.'),
  );
};
