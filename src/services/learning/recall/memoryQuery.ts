/** The setup August looks up memories for. An empty field means it is not known. */
export interface MemoryRetrievalQuery {
    coin?: string;
    direction?: string;
    family?: string;
    pattern?: string;
    regime?: string;
}
