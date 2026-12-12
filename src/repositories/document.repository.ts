import { prisma } from "../config/database";
import type { PageInformation } from "../services/pdf.service";

interface SaveDocumentData {
  attachmentId: string;
  filename: string | null;
  sha256: string;
  totalPages: number;
  pages: PageInformation[];
}

export class DocumentRepository {
  async saveDocument(data: SaveDocumentData) {
    // 1. Verify page coverage
    if (
      !Number.isInteger(data.totalPages) ||
      data.totalPages <= 0 ||
      data.pages.length !== data.totalPages
    ) {
      throw new Error("Page count mismatch");
    }

    const sortedPages = [...data.pages].sort(
      (a, b) => a.pageNumber - b.pageNumber
    );

    for (let i = 0; i < sortedPages.length; i++) {
      if (sortedPages[i]!.pageNumber !== i + 1) {
        throw new Error("Missing or duplicate page number");
      }
    }

    // 2. Persist document and pages
    const documentId = await prisma.$transaction(
      async (tx) => {
        const document = await tx.document.upsert({
          where: {
            attachmentId: data.attachmentId,
          },
          update: {},
          create: {
            attachmentId: data.attachmentId,
            filename: data.filename,
            sourceSha256: data.sha256,
            totalPages: data.totalPages,
          },
        });

        // Verify existing document identity
        if (
          document.sourceSha256 !== data.sha256 ||
          document.totalPages !== data.totalPages
        ) {
          throw new Error("Document identity mismatch");
        }

        // 3. Store each physical page
        for (const page of sortedPages) {
          const pageData = {
            width: page.width,
            height: page.height,
            rotation: page.rotation,
            nativeTextLength: page.nativeTextLength,
            requiresOCR: page.requiresOCR,
            inspectionStatus: page.status,
            inspectionError: page.error,
          };

          await tx.documentPage.upsert({
            where: {
              documentId_pageNumber: {
                documentId: document.id,
                pageNumber: page.pageNumber,
              },
            },
            update: pageData,
            create: {
              documentId: document.id,
              pageNumber: page.pageNumber,
              ...pageData,
            },
          });
        }

        // 4. Update document inspection status
        const hasFailedPages = sortedPages.some(
          (page) => page.status === "FAILED"
        );

        await tx.document.update({
          where: {
            id: document.id,
          },
          data: {
            inspectionStatus: hasFailedPages
              ? "INCOMPLETE"
              : "COMPLETE",
          },
        });

        return document.id;
      },
      {
        timeout: 60000,
      }
    );

    // 5. Read committed records
    const persisted =
      await prisma.document.findUniqueOrThrow({
        where: {
          id: documentId,
        },
        include: {
          pages: {
            orderBy: {
              pageNumber: "asc",
            },
          },
        },
      });

    // 6. Verify committed page coverage
    if (
      persisted.sourceSha256 !== data.sha256 ||
      persisted.totalPages !== data.totalPages ||
      persisted.pages.length !== data.totalPages
    ) {
      throw new Error("Document persistence verification failed");
    }

    for (let i = 0; i < sortedPages.length; i++) {
      const expected = sortedPages[i]!;
      const actual = persisted.pages[i]!;

      if (
        actual.pageNumber !== expected.pageNumber ||
        actual.width !== expected.width ||
        actual.height !== expected.height ||
        actual.rotation !== expected.rotation ||
        actual.nativeTextLength !== expected.nativeTextLength ||
        actual.requiresOCR !== expected.requiresOCR ||
        actual.inspectionStatus !== expected.status ||
        actual.inspectionError !== expected.error
      ) {
        throw new Error(
          `Page ${expected.pageNumber} verification failed`
        );
      }
    }

    return persisted;
  }

  async getDocument(documentId: string) {
    return prisma.document.findUnique({
      where: {
        id: documentId,
      },
      include: {
        pages: {
          orderBy: {
            pageNumber: "asc",
          },
        },
      },
    });
  }

  async getPendingPages(documentId: string) {
    return prisma.documentPage.findMany({
      where: {
        documentId,
        inspectionStatus: "ENUMERATED",
        extractionStatus: {
          in: ["PENDING", "FAILED"],
        },
      },
      orderBy: {
        pageNumber: "asc",
      },
    });
  }
}